// mount-animation-toggle.ts — the page's own play and pause button for a scene.

interface SceneAnimationToggleHost {
  mount: any;
  motion: any;
  // The mount's owner record: two mounts in one control scope each take a button of their own.
  owner: any;
  paused(): boolean;
  toggle(): void;
}

// Declarative controls and shared transports drive one scene clock.
// Mirror its state for semantic controls, respect reduced motion, and
// sleep the render loop while paused.
function createSceneAnimationToggle(host: SceneAnimationToggleHost) {
  const { mount, motion, owner } = host;
  let button: any = null;

  function publish() {
    const mode = motion.reducedMotion ? "reduced-motion" : (host.paused() ? "paused" : "playing");
    setAttrValue(mount, sceneAttr("animation-state"), mode);
    if (!button) return;
    setAttrValue(button, sceneAttr("animation-state"), mode);
    if (motion.reducedMotion) {
      button.setAttribute("disabled", "disabled");
    } else {
      button.removeAttribute("disabled");
    }
    button.setAttribute("aria-pressed", host.paused() ? "true" : "false");
  }

  function onClick() {
    if (!motion.reducedMotion) host.toggle();
  }

  // Take the first free button in the mount's control scope.
  function bind() {
    if (typeof document === "undefined" || !mount.closest) return;
    const scope = mount.closest("[" + sceneAttr("control-scope") + "]");
    if (!scope || typeof scope.querySelectorAll !== "function") return;
    for (const candidate of scope.querySelectorAll("[" + sceneAttr("animation-toggle") + "]")) {
      const other = candidate.__gosxScene3DOwner;
      if (other && other.m !== mount) continue;
      candidate.__gosxScene3DOwner = owner;
      button = candidate;
      break;
    }
    if (button && typeof button.addEventListener === "function") {
      button.addEventListener("click", onClick);
    }
    publish();
  }

  function dispose() {
    if (!button) return;
    if (typeof button.removeEventListener === "function") {
      button.removeEventListener("click", onClick);
    }
    if (button.__gosxScene3DOwner === owner) {
      delete button.__gosxScene3DOwner;
    }
  }

  return { publish, bind, dispose };
}
