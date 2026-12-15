// GoSX DOM Patch Applier
// Receives structured PatchOp objects from the WASM reconciler and applies them
// to the DOM. This is NOT a differ — the Go WASM side does all diffing; this
// module only executes the resulting operations.
//
// Patch operations match the Go PatchKind enum in vm/ops.go:
//   0 = SetText        5 = RemoveElement
//   1 = SetAttr        6 = ReplaceElement
//   2 = RemoveAttr     7 = Reorder
//   3 = CreateElement  8 = SetValue
//   4 = CreateText     9 = SetHTML
//  10 = SetDispatch   11 = RemoveDispatch (framework event bindings only)

(function () {
  "use strict";

  const gosxHost = window.__gosx.host;
  const gosxHostCompatibility = gosxHost.compatibility;
  const gosxRuntime = window.__gosx.runtime;

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------

  // PatchKind enum — must stay in sync with Go's vm.PatchKind iota.
  var PATCH_SET_TEXT        = 0;
  var PATCH_SET_ATTR        = 1;
  var PATCH_REMOVE_ATTR     = 2;
  var PATCH_CREATE_ELEMENT  = 3;
  var PATCH_CREATE_TEXT     = 4;
  var PATCH_REMOVE_ELEMENT  = 5;
  var PATCH_REPLACE_ELEMENT = 6;
  var PATCH_REORDER         = 7;
  var PATCH_SET_VALUE       = 8;
  var PATCH_SET_HTML        = 9;
  var PATCH_SET_DISPATCH    = 10;
  var PATCH_REMOVE_DISPATCH = 11;

  // A <tr> that is a direct child of <table> in the island's tree sits inside a
  // <tbody> in the DOM, because the HTML parser adds one. The server writes that
  // <tbody> itself and marks it with this attribute. The marked element has no
  // node in the island's tree, so every index that counts a table's children
  // reads through it: the table's children are the marked <tbody>'s children
  // in its place. A <tbody> the author wrote has no mark and counts as itself.
  var IMPLICIT_ATTR = "data-gosx-implicit";

  // Placeholder comment emitted by SSR for an empty text node that has
  // following siblings. HTML parsers drop empty text nodes between tags, which
  // would shift later sibling indices relative to the Go VDOM; counting this
  // marker as an effective child preserves sibling indices, and SetText
  // replaces it in-place with a live Text node.
  var EMPTY_TEXT_MARKER = "gosx-empty-text";

  // Namespaces for elements created after load. document.createElement always
  // makes an HTML element, so <svg> and <path> created that way draw nothing.
  var HTML_NS = "http://www.w3.org/1999/xhtml";
  var SVG_NS = "http://www.w3.org/2000/svg";
  var MATHML_NS = "http://www.w3.org/1998/Math/MathML";
  var XLINK_NS = "http://www.w3.org/1999/xlink";
  var XML_NS = "http://www.w3.org/XML/1998/namespace";
  var XMLNS_NS = "http://www.w3.org/2000/xmlns/";

  // Children of these elements are HTML again (the HTML parser's integration
  // points): foreignObject, desc and title in SVG, and the MathML text leaves.
  var SVG_HTML_INTEGRATION = new Set(["foreignObject", "desc", "title"]);
  var MATHML_HTML_INTEGRATION = new Set(["mi", "mo", "mn", "ms", "mtext"]);

  // HTML presence attributes. A SetAttr means present regardless of op.text;
  // a RemoveAttr means absent. String states such as hidden="until-found"
  // arrive only from SSR; typed island bools reconcile as presence changes.
  var BOOL_ATTRS = new Set([
    "allowfullscreen", "alpha", "async", "autofocus", "autoplay",
    "checked", "controls", "default", "defer", "disabled",
    "formnovalidate", "headingreset", "hidden", "inert", "ismap",
    "itemscope", "loop", "multiple", "muted", "nomodule", "novalidate",
    "open", "playsinline", "readonly", "required", "reversed", "selected",
    "shadowrootclonable", "shadowrootcustomelementregistry",
    "shadowrootdelegatesfocus", "shadowrootserializable",
  ]);
  var BOOL_PROP_NAMES: Record<string, string> = {
    allowfullscreen: "allowFullscreen",
    formnovalidate: "formNoValidate",
    headingreset: "headingReset",
    ismap: "isMap",
    itemscope: "itemScope",
    nomodule: "noModule",
    novalidate: "noValidate",
    playsinline: "playsInline",
    readonly: "readOnly",
    shadowrootclonable: "shadowRootClonable",
    shadowrootcustomelementregistry: "shadowRootCustomElementRegistry",
    shadowrootdelegatesfocus: "shadowRootDelegatesFocus",
    shadowrootserializable: "shadowRootSerializable",
  };

  // Missing paths can happen briefly when a high-frequency signal races a DOM
  // subtree replacement. The operation is already safe to skip; warn once per
  // path/kind so live game loops do not flood the console.
  var missingPatchPathWarnings = new Set();
  var MAX_MISSING_PATCH_WARNINGS = 64;

  // ---------------------------------------------------------------------------
  // Entry point — called from WASM via the bridge
  // ---------------------------------------------------------------------------

  /** Apply decoded patch operations to an island's DOM subtree. */
  function applyPatchOperations(islandID: any, ops: any) {
    var islandWrapper = document.getElementById(islandID);
    if (!islandWrapper) {
      if (typeof console !== "undefined") {
        console.warn("[gosx/patch] island root #" + islandID + " not found");
      }
      return;
    }
    // The island wrapper (id="gosx-island-N") contains the component root
    // as its first element child. Patch paths are relative to the component
    // root, not the wrapper.
    var root = islandWrapper.firstElementChild || islandWrapper;

    if (!ops || ops.length === 0) return;

    // Preserve the user's focus and selection so patching doesn't disrupt them.
    var focusState = saveFocus(root);

    // Apply every operation in order.  The WASM side guarantees a safe ordering
    // (e.g. removals go last-to-first so indices stay valid).
    beginPathCache(root);
    try {
      for (var i = 0; i < ops.length; i++) {
        applyPatch(root, ops[i]);
      }
    } finally {
      endPathCache();
    }

    // Restore focus / cursor position.
    restoreFocus(focusState);
  }

  /**
   * Apply a batch of patch operations from the compatibility JSON boundary.
   *
   * @param {string} islandID  - The DOM id of the island root element.
   * @param {string} patchOpsJSON - JSON-encoded array of PatchOp objects.
   */
  function applyPatchesJSON(islandID: any, patchOpsJSON: any) {
    var ops: any;
    try {
      ops = JSON.parse(patchOpsJSON);
    } catch (e) {
      if (typeof console !== "undefined") {
        console.error("[gosx/patch] failed to parse patch ops:", e);
      }
      return;
    }
    applyPatchOperations(islandID, ops);
  }

  /**
   * Apply the O4 binary patch mailbox. The browser decodes the payload once,
   * then reuses the exact same DOM applier as the JSON compatibility path.
   *
   * @param {string} islandID - Callback id retained for old bridge callers.
   * @param {Uint8Array|ArrayBuffer} mailbox - GoSX mailbox response.
   */
  function applyPatchMailbox(islandID: any, mailbox: any) {
    try {
      var decoded = decodePatchMailbox(mailbox);
      var decodedIslandID = decoded.islandID || islandID;
      if (islandID && decodedIslandID !== islandID) {
        throw new Error("runtime patch mailbox island id mismatch");
      }
      applyPatchOperations(decodedIslandID, decoded.patches);
    } catch (e) {
      if (typeof console !== "undefined") {
        console.error("[gosx/patch] failed to decode patch mailbox:", e);
      }
    }
  }

  function decodePatchMailbox(input: any) {
    var runtimeMailbox = gosxRuntime.mailbox;
    if (runtimeMailbox && typeof runtimeMailbox.decodePatchMailbox === "function") {
      return runtimeMailbox.decodePatchMailbox(input);
    }
    throw new Error("runtime mailbox codec is unavailable");
  }

  // ---------------------------------------------------------------------------
  // Path resolution cache
  // ---------------------------------------------------------------------------
  //
  // Ops arrive in depth-first order, so one batch repeats the same path
  // prefixes many times. Uncached, every op re-walks from the island root and
  // every step copies the child list: a 100-row list costs about 41,000
  // child-node visits to place 400 nodes. The cache holds one entry per
  // resolved prefix for the life of one batch, and each entry keeps a cursor
  // so a forward walk resumes where the last one stopped. One list build then
  // costs one pass over the children, not one pass per row.
  //
  // A stale entry patches the wrong element in silence, so every op that
  // changes a child list must dirty the entry owning that list. applyPatch
  // names the dirtied entry per kind. Attribute and value ops change no child
  // list and dirty nothing.

  // Root entry of the batch in flight, or null between batches. A null cache
  // sends every resolve down the plain walk.
  var pathCache: any = null;

  // Marks a path the fast walker refuses. Only slash-separated decimal digits
  // take the cached route; anything else falls back to the lenient parseInt
  // walk so odd paths keep their old behaviour.
  var MALFORMED = { malformed: true };

  /**
   * Build a cache entry.
   *
   * table is true for a <table>, whose children are read through its marked
   * implicit <tbody>; flat memoizes that flattened child list. kids maps
   * effective child index to entry. cursor* memoize the last child resolved
   * here. attached is true only for entries reachable from the cache root; a
   * detached entry reads fine but its position is unknown, so dirtying it
   * dirties the whole cache.
   *
   * @param {Node} node
   * @param {boolean} attached
   */
  function newCacheEntry(node: any, attached: any) {
    return {
      node: node,
      attached: attached,
      table: isTable(node),
      flat: null,
      kids: null,
      cursorIndex: -1,
      cursorRaw: -1,
      cursorNode: null,
    };
  }

  /** Install a fresh cache for one apply pass. */
  function beginPathCache(root: any) {
    pathCache = newCacheEntry(root, true);
  }

  /** Drop the cache so no entry outlives the batch that built it. */
  function endPathCache() {
    pathCache = null;
  }

  /**
   * Forget what an entry knows about its children. Clearing kids releases every
   * descendant, so one call covers the whole subtree below the changed list.
   *
   * @param {Object|null} entry
   */
  function dropChildState(entry: any) {
    if (!entry) return;
    // Unknown position: dirty the root rather than leave a stale descendant.
    if (!entry.attached) entry = pathCache;
    if (!entry) return;
    entry.flat = null;
    entry.kids = null;
    entry.cursorIndex = -1;
    entry.cursorRaw = -1;
    entry.cursorNode = null;
  }

  /**
   * Keep the child state after a node was appended past every existing child.
   * An append shifts no index, so the memoized children and the cursor stay
   * correct — this is what makes a list build linear.
   *
   * A table is the exception: where an append lands (the marked <tbody> or the
   * table itself) decides its flattened child list, so a table drops its state.
   *
   * @param {Object|null} entry
   */
  function noteChildAppended(entry: any) {
    if (!entry) return;
    if (!entry.attached) {
      dropChildState(pathCache);
      return;
    }
    if (entry.table) dropChildState(entry);
  }

  /**
   * Dirty the entry that owns `path`. Removing or replacing a node changes its
   * parent's child list, not its own.
   *
   * @param {Element} root
   * @param {string} path
   */
  function dropParentChildState(root: any, path: any) {
    if (pathCache === null) return;
    var text = String(path == null ? "" : path);
    var cut = text.lastIndexOf("/");
    if (cut < 0) {
      dropChildState(pathCache);
      return;
    }
    dropChildState(resolveEntry(root, text.slice(0, cut)));
  }

  /**
   * Return the effective child of `entry` at `index`, or null. Effective
   * children are elements and text nodes, matching the Go VDOM's child list.
   * The scan resumes from the cursor when index sits at or after it, so a
   * left-to-right build visits each child once.
   *
   * @param {Object} entry
   * @param {number} index
   * @returns {Node|null}
   */
  function effectiveChildAt(entry: any, index: any) {
    if (!(index >= 0)) return null;
    if (entry.table) {
      if (entry.flat === null) entry.flat = getEffectiveChildren(entry.node);
      return index < entry.flat.length ? entry.flat[index] : null;
    }
    var children = entry.node.childNodes;
    if (!children) return null;
    var total = children.length;
    var elementType = Node.ELEMENT_NODE;
    var textType = Node.TEXT_NODE;

    var raw = 0;
    var count = 0;
    if (entry.cursorIndex >= 0 && entry.cursorIndex <= index) {
      if (entry.cursorIndex === index) return entry.cursorNode;
      raw = entry.cursorRaw + 1;
      count = entry.cursorIndex + 1;
    }

    for (; raw < total; raw++) {
      var child = children[raw];
      var kind = child.nodeType;
      if (kind !== elementType && kind !== textType && !isEmptyTextMarker(child)) continue;
      if (count === index) {
        entry.cursorIndex = index;
        entry.cursorRaw = raw;
        entry.cursorNode = child;
        return child;
      }
      count++;
    }
    return null;
  }

  /** Return the memoized cache entry for the child at `index`, or null. */
  function childEntry(entry: any, index: any) {
    var kids = entry.kids;
    if (kids !== null) {
      var cached = kids.get(index);
      if (cached !== undefined) return cached;
    }
    var node = effectiveChildAt(entry, index);
    if (node === null) return null;
    var created = newCacheEntry(node, true);
    if (kids === null) {
      kids = new Map();
      entry.kids = kids;
    }
    kids.set(index, created);
    return created;
  }

  /**
   * Walk `path` through the cache, memoizing every prefix. Returns the entry,
   * null when the path does not resolve, or MALFORMED when the path is not a
   * plain slash-separated digit list.
   *
   * @param {string} path
   * @returns {Object|null}
   */
  function walkCachedPath(path: any) {
    var entry = pathCache;
    var len = path.length;
    var i = 0;
    for (;;) {
      var value = 0;
      var digits = 0;
      while (i < len) {
        var code = path.charCodeAt(i);
        if (code === 47) break; // '/'
        if (code < 48 || code > 57) return MALFORMED;
        value = value * 10 + (code - 48);
        digits++;
        i++;
      }
      if (digits === 0) return MALFORMED;
      entry = childEntry(entry, value);
      if (entry === null) return null;
      if (i >= len) return entry;
      i++; // step over the separator
    }
  }

  // ---------------------------------------------------------------------------
  // Path resolution
  // ---------------------------------------------------------------------------

  /**
   * Resolve a slash-separated index path to a DOM node relative to an island
   * root.  For example "0/2/1" means root → child[0] → child[2] → child[1].
   *
   * Returns null if the path is invalid or the target no longer exists.
   *
   * @param {Element} root - The island root element.
   * @param {string}  path - Slash-separated child indices, or "" for root.
   * @returns {Node|null}
   */
  function resolvePath(root: any, path: any) {
    var entry = resolveEntry(root, path);
    return entry === null ? null : entry.node;
  }

  /**
   * Resolve a path to a cache entry, which mutating callers need so they can
   * dirty it. Rejected paths and resolves made between batches get a detached
   * entry: correct to read, safe to dirty.
   *
   * @param {Element} root
   * @param {string} path
   * @returns {Object|null}
   */
  function resolveEntry(root: any, path: any) {
    if (!path || path === "") {
      return pathCache !== null ? pathCache : newCacheEntry(root, false);
    }
    if (pathCache !== null) {
      var entry = walkCachedPath(path);
      if (entry !== MALFORMED) return entry;
    }
    var node = walkPathUncached(root, path);
    return node === null ? null : newCacheEntry(node, false);
  }

  /**
   * Walk a path with no cache. The original resolver, kept for malformed paths
   * and for resolves made outside a batch.
   *
   * @param {Element} root
   * @param {string} path
   * @returns {Node|null}
   */
  function walkPathUncached(root: any, path: any) {
    var indices = path.split("/");
    var node = root;

    for (var i = 0; i < indices.length; i++) {
      var idx = parseInt(indices[i], 10);
      if (isNaN(idx)) return null;

      var children = getEffectiveChildren(node);
      if (idx < 0 || idx >= children.length) return null;
      node = children[idx];
    }

    return node;
  }

  /**
   * Resolve the parent node and final child index for a slash-separated path.
   *
   * @param {Element} root
   * @param {string} path
   * @returns {{parent: Node, index: number}|null}
   */
  function resolveParentPath(root: any, path: any) {
    if (!path || path === "") return null;

    var parts = String(path).split("/");
    var rawIndex = parts.pop();
    var idx = parseInt(rawIndex as string, 10);
    if (isNaN(idx) || idx < 0) return null;

    var parentPath = parts.join("/");
    var parent = resolvePath(root, parentPath);
    if (!parent || parent.nodeType !== Node.ELEMENT_NODE) return null;

    return { parent: parent, index: idx };
  }

  /**
   * Browsers may omit empty text nodes that exist in the Go VDOM. If a SetText
   * targets one of those paths, recreate the missing text node so high-frequency
   * signal patches stay deterministic instead of becoming noisy no-ops.
   *
   * @param {Element} root
   * @param {string} path
   * @returns {Node|null}
   */
  function createMissingTextTarget(root: any, path: any) {
    var resolved = resolveParentPath(root, path);
    if (!resolved) return null;

    var children = getEffectiveChildren(resolved.parent);
    if (resolved.index > children.length) return null;

    var doc = resolved.parent.ownerDocument ||
      (typeof document !== "undefined" ? document : null);
    if (!doc || typeof doc.createTextNode !== "function") return null;

    var textNode = doc.createTextNode("");
    if (resolved.index >= children.length) {
      resolved.parent.appendChild(textNode);
    } else {
      var before = children[resolved.index];
      before.parentNode.insertBefore(textNode, before);
    }
    // The insert changed the parent's child list. Dirty it so later ops see
    // the new node instead of a cached pre-insert sibling.
    dropParentChildState(root, path);
    return textNode;
  }

  /** True for a <table> element, the only parent of a marked implicit <tbody>. */
  function isTable(node: any) {
    return node.nodeType === Node.ELEMENT_NODE &&
      String(node.localName || node.tagName).toLowerCase() === "table";
  }

  /** True for a <tbody> the server added around a table's direct rows. */
  function isImplicitWrapper(node: any) {
    return node.nodeType === Node.ELEMENT_NODE &&
      typeof node.hasAttribute === "function" &&
      node.hasAttribute(IMPLICIT_ATTR) &&
      String(node.localName || node.tagName).toLowerCase() === "tbody";
  }

  /** True for a <tr> element. */
  function isRowElement(node: any) {
    return node.nodeType === Node.ELEMENT_NODE &&
      String(node.localName || node.tagName).toLowerCase() === "tr";
  }

  /**
   * True for an SSR placeholder comment standing in for an empty text node.
   *
   * @param {any} node
   * @returns {boolean}
   */
  function isEmptyTextMarker(node: any): boolean {
    return node !== null &&
      node.nodeType === Node.COMMENT_NODE &&
      node.data === EMPTY_TEXT_MARKER;
  }

  /**
   * Return the "effective" child list of a node — elements, text nodes, and
   * SSR empty-text markers, excluding ordinary comment nodes and other
   * non-renderable nodes. This matches the child list the Go VDOM sees. A
   * table's list reads through its marked implicit <tbody> (see IMPLICIT_ATTR).
   *
   * @param {Node} node
   * @returns {Node[]}
   */
  function getEffectiveChildren(node: any) {
    var result: any[] = [];
    appendEffectiveChildren(result, node, isTable(node));
    return result;
  }

  function appendEffectiveChildren(result: any, node: any, throughWrappers: any) {
    var children = node.childNodes;
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (throughWrappers && isImplicitWrapper(child)) {
        appendEffectiveChildren(result, child, false);
      } else if (
        child.nodeType === Node.ELEMENT_NODE ||
        child.nodeType === Node.TEXT_NODE ||
        isEmptyTextMarker(child)
      ) {
        result.push(child);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Patch dispatcher
  // ---------------------------------------------------------------------------

  /**
   * Apply a single PatchOp to the DOM.
   *
   * @param {Element} root - Island root element.
   * @param {Object}  op   - A PatchOp object (deserialized from JSON).
   */
  function applyPatch(root: any, op: any) {
    var entry = resolveEntry(root, op.path);
    var target = entry === null ? null : entry.node;

    if (!target && op.kind === PATCH_SET_TEXT) {
      target = createMissingTextTarget(root, op.path);
      // The fresh text node owns no children, so there is nothing to dirty.
      entry = null;
    }

    if (!target) {
      warnUnresolvedPath(op);
      return;
    }

    switch (op.kind) {
      case PATCH_SET_TEXT:
        if (isEmptyTextMarker(target)) {
          if (replaceEmptyTextMarker(target, op.text)) {
            dropParentChildState(root, op.path);
          }
          break;
        }
        applySetText(target, op);
        // textContent replaces every child of an element target.
        dropChildState(entry);
        break;

      case PATCH_SET_ATTR:
        applySetAttr(target, op);
        break;

      case PATCH_REMOVE_ATTR:
        applyRemoveAttr(target, op);
        break;

      case PATCH_CREATE_ELEMENT:
        // An insert before the end shifts every later sibling; an append
        // shifts nothing, so the memoized children survive it.
        if (applyCreateElement(target, op)) noteChildAppended(entry);
        else dropChildState(entry);
        break;

      case PATCH_CREATE_TEXT:
        if (applyCreateText(target, op)) noteChildAppended(entry);
        else dropChildState(entry);
        break;

      case PATCH_REMOVE_ELEMENT:
        applyRemoveElement(target);
        // The target leaves its parent's child list.
        dropParentChildState(root, op.path);
        break;

      case PATCH_REPLACE_ELEMENT:
        applyReplaceElement(target, op);
        // A different node now sits at this index of the parent.
        dropParentChildState(root, op.path);
        break;

      case PATCH_REORDER:
        applyReorder(target, op);
        dropChildState(entry);
        break;

      case PATCH_SET_VALUE:
        applySetValue(target, op);
        break;

      case PATCH_SET_DISPATCH:
        if (gosxHost.attributes.isReservedDispatchName(op.attrName)) target.setAttribute(op.attrName, op.text);
        break;

      case PATCH_REMOVE_DISPATCH:
        if (gosxHost.attributes.isReservedDispatchName(op.attrName)) target.removeAttribute(op.attrName);
        break;

      case PATCH_SET_HTML:
        applySetHTML(target, op);
        dropChildState(entry);
        break;

      default:
        if (typeof console !== "undefined") {
          console.warn("[gosx/patch] unknown patch kind: " + op.kind);
        }
    }
  }

  /** Warn once per path/kind pair that failed to resolve. */
  function warnUnresolvedPath(op: any) {
    var warnKey = String(op.path || "") + ":" + String(op.kind);
    if (
      typeof console !== "undefined" &&
      !missingPatchPathWarnings.has(warnKey) &&
      missingPatchPathWarnings.size < MAX_MISSING_PATCH_WARNINGS
    ) {
      missingPatchPathWarnings.add(warnKey);
      console.warn(
        "[gosx/patch] could not resolve path: " + op.path +
        " (kind=" + op.kind + ")"
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Individual patch operations
  // ---------------------------------------------------------------------------

  /**
   * Kind 0 — SetText: replace the text content of the target node.
   */
  function applySetText(target: any, op: any) {
    // Works for both text nodes and element nodes.
    // For text nodes, textContent sets the node's data.
    // For elements, it replaces all children with a single text node.
    target.textContent = op.text;
  }

  /**
   * Replace an SSR empty-text comment marker in-place with a real Text node
   * carrying `text`. Setting textContent directly on a comment node would
   * leave an invisible comment and break marker recognition.
   *
   * @param {any} marker
   * @param {any} text
   * @returns {boolean}
   */
  function replaceEmptyTextMarker(marker: any, text: any): boolean {
    var parent = marker && marker.parentNode;
    if (!parent) return false;
    var doc = parent.ownerDocument || marker.ownerDocument ||
      (typeof document !== "undefined" ? document : null);
    if (!doc || typeof doc.createTextNode !== "function") return false;
    var textNode = doc.createTextNode(text == null ? "" : String(text));
    parent.replaceChild(textNode, marker);
    return true;
  }

  /**
   * Kind 1 — SetAttr: set an attribute or DOM property.
   * Boolean properties (checked, disabled, selected) are coerced to booleans.
   * The "value" property is set directly to avoid attribute/property mismatch.
   */
  function applySetAttr(target: any, op: any) {
    setAttr(target, op.attrName, op.text);
  }

  /**
   * Kind 2 — RemoveAttr: remove an attribute from the target element.
   * For DOM properties, we also reset the property value.
   */
  function applyRemoveAttr(target: any, op: any) {
    var name = op.attrName;
    if (gosxHost.attributes.isReservedDispatchName(name) && !legacyDispatchAttrs()) return;

    target.removeAttribute(name);

    // Also clear the corresponding live DOM property when the element exposes
    // one (checked/selected/muted and the ordinary reflected booleans).
    var normalized = String(name).toLowerCase();
    if (BOOL_ATTRS.has(normalized)) {
      var prop = BOOL_PROP_NAMES[normalized] || normalized;
      if (prop in target) target[prop] = false;
    } else if (name === "value") {
      target.value = "";
    }
  }

  /**
   * Kind 3 — CreateElement: create a new element and insert it as a child of
   * the target (the path points to the *parent*).
   *
   * op.tag      — tag name for the new element (e.g. "div").
   * op.text     — optional initial text content.
   * op.children — optional [insertIndex] indicating position among siblings.
   *
   * Returns true when the node landed after every existing child.
   */
  function applyCreateElement(target: any, op: any) {
    var el = createElementIn(target, op.tag);

    if (op.text) {
      el.textContent = op.text;
    }

    return insertChildAt(target, el, op);
  }

  /**
   * Match the HTML parser's foreign-content integration points. Foreign
   * descendants inherit their namespace; only HTML content and integration
   * points enter SVG/MathML based on the new tag. A missing parent means HTML.
   *
   * @param {Node|null} parent
   * @param {string} tag
   * @returns {string}
   */
  function namespaceFor(parent: any, tag: any) {
    var lower = String(tag).toLowerCase();
    var ns = parent && parent.nodeType === Node.ELEMENT_NODE ? parent.namespaceURI : null;
    if (ns === SVG_NS) {
      var svgName = String(parent.localName || parent.tagName);
      if (!SVG_HTML_INTEGRATION.has(svgName)) return SVG_NS;
    }
    if (ns === MATHML_NS) {
      var mathName = String(parent.localName || parent.tagName);
      if (mathName === "annotation-xml") {
        if (lower === "svg") return SVG_NS;
        var encoding = String(parent.getAttribute("encoding") || "").toLowerCase();
        if (encoding !== "text/html" && encoding !== "application/xhtml+xml") return MATHML_NS;
      } else if (!MATHML_HTML_INTEGRATION.has(mathName) || lower === "mglyph" || lower === "malignmark") return MATHML_NS;
    }
    if (lower === "svg") return SVG_NS;
    if (lower === "math") return MATHML_NS;
    return HTML_NS;
  }

  /**
   * Create an element for `tag` in the namespace its parent implies. HTML tags
   * still go through createElement, which lowercases the name; foreign tags go
   * through createElementNS, which keeps names such as "foreignObject".
   *
   * @param {Node|null} parent
   * @param {string} tag
   * @returns {Element}
   */
  function createElementIn(parent: any, tag: any) {
    var ns = namespaceFor(parent, tag);
    if (ns !== HTML_NS && typeof document.createElementNS === "function") {
      return document.createElementNS(ns, tag);
    }
    return document.createElement(tag);
  }

  /**
   * Kind 4 — CreateText: create a new text node and insert it as a child of
   * the target (the path points to the *parent*).
   *
   * Returns true when the node landed after every existing child.
   */
  function applyCreateText(target: any, op: any) {
    var text = document.createTextNode(op.text == null ? "" : String(op.text));

    return insertChildAt(target, text, op);
  }

  /**
   * Insert `node` into `target` at the offset the op carries. op.children[0]
   * holds the wanted offset; a missing list means append. The child list is
   * read once, because a live NodeList read is not free.
   *
   * @param {Node} target
   * @param {Node} node
   * @param {Object} op
   * @returns {boolean} true when the node landed after every existing child.
   */
  function insertChildAt(target: any, node: any, op: any) {
    if (isTable(target)) return insertIntoTable(target, node, op);
    var children = target.childNodes;
    var count = children.length;
    var insertIdx =
      op.children && op.children.length > 0 ? op.children[0] : count;

    if (insertIdx < count) {
      target.insertBefore(node, children[insertIdx]);
      return false;
    }
    target.appendChild(node);
    return true;
  }

  /**
   * Insert into a table, whose child indices read through a marked implicit
   * <tbody>. A row goes into that <tbody> when its neighbour is there, so rows
   * stay in one group; any other node goes into the table itself.
   *
   * @param {Node} table
   * @param {Node} node
   * @param {Object} op
   * @returns {boolean} true when the node landed after every existing child.
   */
  function insertIntoTable(table: any, node: any, op: any) {
    var logical = getEffectiveChildren(table);
    var at = op.children && op.children.length > 0 ? op.children[0] : logical.length;
    var row = isRowElement(node);

    if (at < logical.length) {
      var ref = logical[at];
      if (row && at > 0) {
        var prev = logical[at - 1];
        if (prev.parentNode !== table && isImplicitWrapper(prev.parentNode)) {
          prev.parentNode.insertBefore(node, prev.nextSibling);
          return false;
        }
      }
      if (row && ref.parentNode === table) {
        // An emptied row group has no row to follow; join it when it sits just
        // before the node this row goes ahead of.
        var gap = ref.previousSibling;
        while (gap && gap.nodeType !== Node.ELEMENT_NODE) gap = gap.previousSibling;
        if (gap && isImplicitWrapper(gap)) {
          gap.appendChild(node);
          return false;
        }
        var rowGroup = implicitRowGroup();
        table.insertBefore(rowGroup, ref);
        rowGroup.appendChild(node);
        return false;
      }
      if (ref.parentNode !== table && !row) {
        // A new explicit section divides a run of implicit rows. Keep the
        // prefix before the section and move the suffix into a new group;
        // moving the section ahead of the whole run shifts later patch paths.
        var group = ref.parentNode;
        if (ref === group.firstChild) table.insertBefore(node, group);
        else {
          var suffix = implicitRowGroup();
          table.insertBefore(node, group.nextSibling);
          table.insertBefore(suffix, node.nextSibling);
          while (ref) {
            var next = ref.nextSibling;
            suffix.appendChild(ref);
            ref = next;
          }
        }
      } else {
        ref.parentNode.insertBefore(node, ref);
      }
      return false;
    }

    var last = table.lastChild;
    while (last && last.nodeType !== Node.ELEMENT_NODE) last = last.previousSibling;
    if (row) {
      if (!last || !isImplicitWrapper(last)) {
        last = implicitRowGroup();
        table.appendChild(last);
      }
      last.appendChild(node);
    } else table.appendChild(node);
    return true;
  }

  function implicitRowGroup() {
    var group = document.createElement("tbody");
    group.setAttribute(IMPLICIT_ATTR, "");
    return group;
  }

  /**
   * Kind 5 — RemoveElement: remove the target node from its parent.
   */
  function applyRemoveElement(target: any) {
    if (target.parentNode) {
      target.parentNode.removeChild(target);
    }
  }

  /**
   * Kind 6 — ReplaceElement: replace the target node with a new element.
   *
   * op.tag  — tag name for the replacement element.
   * op.text — optional text content for the replacement.
   */
  function applyReplaceElement(target: any, op: any) {
    // An empty tag replaces the target with a text node (element-to-text
    // transition); creating an element would keep the old tag's semantics.
    var newEl = op.tag
      ? createElementIn(target.parentNode, op.tag)
      : document.createTextNode(op.text == null ? "" : String(op.text));

    if (op.tag && op.text) {
      newEl.textContent = op.text;
    }

    if (target.parentNode) {
      var parent = target.parentNode;
      var table = isTable(parent) ? parent : (isImplicitWrapper(parent) ? parent.parentNode : null);
      if (table && isTable(table)) {
        var index = getEffectiveChildren(table).indexOf(target);
        insertIntoTable(table, newEl, { children: [index] });
        target.parentNode.removeChild(target);
      } else parent.replaceChild(newEl, target);
    }
  }

  /**
   * Kind 7 — Reorder: reorder the children of the target element according to
   * the index list in op.children.
   *
   * op.children — array of original child indices in the desired new order.
   *               e.g. [2, 0, 1] means: put old child 2 first, then 0, then 1.
   *
   * We snapshot the current children, build a document fragment in the desired
   * order, then swap the contents.  This is a single reflow.
   */
  function applyReorder(target: any, op: any) {
    if (!op.children || op.children.length === 0) return;
    if (isTable(target)) {
      reorderTable(target, op);
      return;
    }

    var currentChildren = Array.from(target.childNodes);
    var fragment = document.createDocumentFragment();

    for (var i = 0; i < op.children.length; i++) {
      var idx = op.children[i];
      if (idx >= 0 && idx < currentChildren.length) {
        fragment.appendChild(currentChildren[idx] as Node);
      }
    }

    // Remove any remaining children not included in the new order, then
    // append the reordered fragment.
    while (target.firstChild) {
      target.removeChild(target.firstChild);
    }
    target.appendChild(fragment);
  }

  /**
   * Reorder a table's children by logical index. Rows are put back into the
   * marked <tbody> elements the table already has, one group per run of rows;
   * every other child goes straight into the table. Children the order omits
   * are dropped, as in the plain reorder.
   */
  function reorderTable(table: any, op: any) {
    var logical = getEffectiveChildren(table);
    var wrappers: any[] = [];
    for (var w = 0; w < table.childNodes.length; w++) {
      if (isImplicitWrapper(table.childNodes[w])) wrappers.push(table.childNodes[w]);
    }

    var ordered: any[] = [];
    for (var i = 0; i < op.children.length; i++) {
      var idx = op.children[i];
      if (idx >= 0 && idx < logical.length) ordered.push(logical[idx]);
    }
    for (var d = 0; d < ordered.length; d++) {
      if (ordered[d].parentNode) ordered[d].parentNode.removeChild(ordered[d]);
    }
    while (table.firstChild) table.removeChild(table.firstChild);
    for (var c = 0; c < wrappers.length; c++) {
      while (wrappers[c].firstChild) wrappers[c].removeChild(wrappers[c].firstChild);
    }

    var next = 0;
    var pos = 0;
    while (pos < ordered.length) {
      var node = ordered[pos];
      if (isRowElement(node)) {
        var group = next < wrappers.length ? wrappers[next++] : implicitRowGroup();
        table.appendChild(group);
        while (pos < ordered.length && isRowElement(ordered[pos])) group.appendChild(ordered[pos++]);
      } else {
        table.appendChild(node);
        pos++;
      }
    }
  }

  /**
   * Kind 8 — SetValue: set an input's value while preserving cursor position.
   * This is separate from SetAttr because it needs special cursor handling to
   * avoid disrupting the user while they type.
   */
  function applySetValue(target: any, op: any) {
    setInputValue(target, op.text);
  }

  /**
   * Kind 9 — SetHTML:
   * assign as text content to avoid HTML injection from malformed patch data.
   */
  function applySetHTML(target: any, op: any) {
    target.textContent = op.text == null ? "" : String(op.text);
  }

  // ---------------------------------------------------------------------------
  // Attribute helpers
  // ---------------------------------------------------------------------------

  function legacyDispatchAttrs() {
    // A versioned patch URL can serve this chunk to an older bootstrap/WASM.
    // Those runtimes predate dispatch opcodes and send markers as ops 1/2.
    // ABI-3 bootstraps already publish this version from the generated contract.
    var support = gosxRuntime.support;
    return support && typeof support.abiVersion === "number" && support.abiVersion < 4;
  }

  /**
   * Set an attribute or DOM property on an element.
   *
   * The value property is written directly so a dirty input updates. HTML
   * boolean attributes update both presence and any reflected live property.
   *
   * @param {Element} el
   * @param {string}  name  - Attribute name.
   * @param {string}  value - Attribute value as a string.
   */
  function setAttr(el: any, name: any, value: any) {
    if (gosxHost.attributes.isReservedDispatchName(name) && !legacyDispatchAttrs()) return;
    var normalized = String(name).toLowerCase();
    value = publicAttribute(normalized, value);
    if (normalized === "hidden" && String(value).toLowerCase() === "until-found") {
      el.setAttribute(name, "until-found");
      return;
    }
    if (BOOL_ATTRS.has(normalized)) {
      el.setAttribute(name, "");
      var prop = BOOL_PROP_NAMES[normalized] || normalized;
      if (prop in el) el[prop] = true;
      return;
    }
    if (name === "value") el.value = value;
    else setAttributeNamespaced(el, name, value);
  }

  /**
   * Set an attribute, using the right namespace for the prefixes that foreign
   * content needs. On an SVG element setAttribute keeps case ("viewBox"), but
   * xlink:href, xml:lang and xmlns:* only work as namespaced attributes.
   */
  function setAttributeNamespaced(el: any, name: any, value: any) {
    var ns = null;
    if (el.namespaceURI && el.namespaceURI !== HTML_NS && typeof el.setAttributeNS === "function") {
      var text = String(name);
      if (text.indexOf("xlink:") === 0) ns = XLINK_NS;
      else if (text.indexOf("xml:") === 0) ns = XML_NS;
      else if (text === "xmlns" || text.indexOf("xmlns:") === 0) ns = XMLNS_NS;
    }
    if (ns !== null) el.setAttributeNS(ns, name, value);
    else el.setAttribute(name, value);
  }

  // VM URLs are authored relative to the application root, just like SSR URLs.
  function publicURL(value: any) {
    value = String(value);
    var meta = document.querySelector && document.querySelector('meta[name="gosx-base-path"]');
    var prefix = meta && meta.getAttribute("content") || "";
    if (!prefix || value.charAt(0) !== "/" || value.charAt(1) === "/" || value.charAt(1) === "\\") return value;
    return prefix + value;
  }

  function publicAttribute(name: any, value: any) {
    if (/^(href|src|action|formaction|poster|data-gosx-(engine-bytecode|region-(src|url)|revalidate-src|live-src|scene3d-.*-url))$/.test(name)) return publicURL(value);
    if (/^data-gosx-(action|reorder-action|transfer-action)$/.test(name)) {
      var split = String(value).indexOf(" ");
      return split < 0 ? publicURL(value) : value.slice(0, split + 1) + publicURL(value.slice(split + 1));
    }
    if (name === "srcset" && String(value).indexOf("data:") < 0) {
      return String(value).split(",").map(function(part: any) {
        var fields = part.trim().split(/\s+/);
        fields[0] = publicURL(fields[0]);
        return fields.join(" ");
      }).join(", ");
    }
    return value;
  }

  // ---------------------------------------------------------------------------
  // Input value with cursor preservation
  // ---------------------------------------------------------------------------

  /**
   * Set an input (or textarea) value while preserving the cursor/selection
   * position.  If the value hasn't changed, this is a no-op — preventing
   * infinite update loops when the input is the source of the signal change.
   *
   * @param {HTMLInputElement|HTMLTextAreaElement} el
   * @param {string} value
   */
  function setInputValue(el: any, value: any) {
    // No-op guard: avoid touching the element if the value is already correct.
    // This is critical to prevent event-loop feedback when the user is typing
    // and their input triggers a signal that re-renders the same value.
    if (el.value === value) return;

    // Snapshot cursor position before mutating value.
    var start = (el as any).selectionStart;
    var end = (el as any).selectionEnd;

    el.value = value;

    // Restore cursor only if this element is currently focused and supports
    // selection (inputs of type text/textarea/search/url/tel/password).
    if (document.activeElement === el && start !== null) {
      // Clamp to new value length in case the value got shorter.
      (el as any).selectionStart = Math.min(start, value.length);
      (el as any).selectionEnd = Math.min(end, value.length);
    }
  }

  // ---------------------------------------------------------------------------
  // Focus preservation
  // ---------------------------------------------------------------------------

  /**
   * Capture the currently focused element's identity and selection state so we
   * can restore it after patching.  We record both the element's ID (fast
   * lookup) and its path from the island root (fallback when no ID is set).
   *
   * @param {Element} islandRoot
   * @returns {Object|null} Focus state descriptor, or null if nothing focused.
   */
  function saveFocus(islandRoot: any) {
    var active: any = document.activeElement;

    // Nothing interesting focused.
    if (!active || active === document.body || active === document.documentElement) {
      return null;
    }

    // Only save focus for elements inside this island.
    if (!islandRoot.contains(active)) return null;

    var state: any = {
      id: active.id || null,
      tagName: active.tagName,
      selectionStart: null,
      selectionEnd: null,
      path: null,
    };

    // Capture selection/cursor position if the element supports it.
    try {
      if (active.selectionStart !== undefined) {
        state.selectionStart = active.selectionStart;
        state.selectionEnd = active.selectionEnd;
      }
    } catch (e) {
      // Some input types (color, range, etc.) throw on selectionStart access.
    }

    // Build a path from the island root so we can find the element again even
    // if it doesn't have an ID.
    if (!state.id) {
      state.path = buildPathFromRoot(islandRoot, active);
    }

    return state;
  }

  /**
   * Restore focus and selection after patching.  Best-effort: if the target
   * element was removed or the DOM changed too drastically, we silently skip.
   *
   * @param {Object|null} state - Focus state from saveFocus().
   */
  function restoreFocus(state: any) {
    if (!state) return;

    var target: any = null;

    // Strategy 1: look up by ID (fast, reliable).
    if (state.id) {
      target = document.getElementById(state.id);
    }

    // Strategy 2: walk the saved path from island root.
    if (!target && state.path) {
      target = walkPath(state.path);
    }

    if (!target) return;

    // Only refocus if the tag matches — avoids focusing a completely different
    // element that happens to be at the same path after a major re-render.
    if (target.tagName !== state.tagName) return;

    target.focus();

    // Restore cursor / selection.
    if (state.selectionStart !== null && state.selectionStart !== undefined) {
      try {
        target.selectionStart = state.selectionStart;
        target.selectionEnd = state.selectionEnd;
      } catch (e) {
        // Not all focusable elements support selection (e.g. <button>).
      }
    }
  }

  /**
   * Build a path descriptor from an island root down to a descendant element.
   * The path is an array of objects recording each step: the parent element and
   * the child's index among its siblings.
   *
   * We store references to the actual parent nodes rather than just indices so
   * that walkPath can recover even if the DOM was partially mutated.
   *
   * @param {Element} root
   * @param {Element} target
   * @returns {Array|null}
   */
  function buildPathFromRoot(root: any, target: any) {
    var path: any[] = [];
    var node: any = target;

    while (node && node !== root) {
      var parent = node.parentNode;
      if (!parent) return null;

      // Find this node's index among its parent's children.
      var idx = childIndex(parent, node);
      if (idx === -1) return null;

      path.unshift({ parentId: parent.id || null, index: idx });
      node = parent;
    }

    // If we never reached root, the target wasn't inside the island.
    if (node !== root) return null;

    // Store root ID so walkPath knows where to start.
    return { rootId: root.id, steps: path };
  }

  /**
   * Walk a saved path to find the target element.  Returns null if the path is
   * no longer valid.
   *
   * @param {Object} path - Path descriptor from buildPathFromRoot().
   * @returns {Element|null}
   */
  function walkPath(path: any) {
    if (!path || !path.rootId) return null;

    var node: any = document.getElementById(path.rootId);
    if (!node) return null;

    for (var i = 0; i < path.steps.length; i++) {
      var step = path.steps[i];
      var children: any = node.childNodes;
      if (step.index < 0 || step.index >= children.length) return null;
      node = children[step.index];
    }

    return node;
  }

  /**
   * Find the index of a child node among its parent's childNodes.
   *
   * @param {Node} parent
   * @param {Node} child
   * @returns {number} Index, or -1 if not found.
   */
  function childIndex(parent: any, child: any) {
    var children: any = parent.childNodes;
    for (var i = 0; i < children.length; i++) {
      if (children[i] === child) return i;
    }
    return -1;
  }

  gosxHost.patch = Object.assign(gosxHost.patch || {}, {
    dispatchOps: 1,
    apply: applyPatchOperations,
    applyJSON: applyPatchesJSON,
    applyMailbox: applyPatchMailbox,
  });
  gosxHostCompatibility.install("__gosx_apply_patches", applyPatchesJSON);

})();
