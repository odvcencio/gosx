  function sceneManagedControlSetPanelOpen(panel, toggle, open) {
    const value = open ? "true" : "false";
    if (panel) panel.setAttribute("data-gosx-scene3d-panel-open", value);
    if (toggle) toggle.setAttribute("aria-expanded", value);
    const scope = (panel && panel.closest && panel.closest("[data-gosx-scene3d-panel-scope]"))
      || (toggle && toggle.closest && toggle.closest("[data-gosx-scene3d-panel-scope]"));
    if (scope) {
      const id = panel && panel.id ? panel.id : "";
      if (open && id) {
        scope.setAttribute("data-gosx-scene3d-active-panel", id);
      } else if (scope.getAttribute("data-gosx-scene3d-active-panel") === id) {
        scope.removeAttribute("data-gosx-scene3d-active-panel");
      }
    }
  }

  function sceneManagedControlBindPanelToggles(root) {
    if (typeof document === "undefined") return function() {};
    const scope = root && typeof root.querySelectorAll === "function" ? root : document;
    const toggles = Array.prototype.slice.call(scope.querySelectorAll("[data-gosx-scene3d-panel-toggle]"));
    const disposers = [];
    toggles.forEach(function(toggle) {
      const target = toggle.getAttribute("data-gosx-scene3d-panel-toggle") || toggle.getAttribute("aria-controls") || "";
      const panel = target ? document.getElementById(target) : null;
      if (!panel) return;
      const prior = toggle.__gosxScene3DPanelToggle;
      if (prior && typeof prior.dispose === "function") prior.dispose();
      let open = panel.getAttribute("data-gosx-scene3d-panel-open") === "true";
      function apply() {
        sceneManagedControlSetPanelOpen(panel, toggle, open);
      }
      function onClick(event) {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        open = !open;
        apply();
      }
      toggle.addEventListener("click", onClick);
      apply();
      const binding = {
        dispose: function() {
          toggle.removeEventListener("click", onClick);
          if (toggle.__gosxScene3DPanelToggle === binding) {
            delete toggle.__gosxScene3DPanelToggle;
          }
        },
      };
      toggle.__gosxScene3DPanelToggle = binding;
      disposers.push(binding.dispose);
    });
    return function() {
      disposers.forEach(function(dispose) { dispose(); });
    };
  }

  let sceneManagedLeafProfiles;
  function sceneManagedLazyBind(name, form, mount, state, apply, options) {
    let disposed = false, binding;
    function bind(api) {
      if (disposed) return;
      sceneManagedLeafProfiles ||= api.create({
    SCENE_CMD_SET_MODELS, SCENE_CMD_SET_PARTICLES, SCENE_CMD_SET_TRANSFORM, sceneNumber,
    sceneRayIntersectAABB, sceneRayIntersectPlane, sceneRayIntersectSphere,
    sceneRayIntersectYPlane, sceneRaycastPickGroup, sceneRenderCamera, sceneRotatePoint,
    sceneScreenToRay,
  });
      binding = sceneManagedLeafProfiles[name](form, mount, state, apply, options);
    }
    const api = window.__gosx_scene3d_control_forms_api;
    if (api) bind(api);
    else sceneEnsureMoonshotChunkLoaded("control-forms").then(result => bind(result.api), () => {});
    return { dispose() { disposed = true; binding?.dispose(); } };
  }

  const SCENE_MANAGED_CONTROL_PROFILES = {};

  function registerSceneManagedControlProfile(name, profile) {
    const key = String(name || "").trim();
    if (!key || !profile || typeof profile.selector !== "string" || typeof profile.bind !== "function") {
      return false;
    }
    SCENE_MANAGED_CONTROL_PROFILES[key] = {
      selector: profile.selector,
      bind: profile.bind,
    };
    return true;
  }

  function publishSceneManagedControlProfiles() {
    if (typeof window === "undefined") return;
    window.__gosx_scene3d_control_profiles = SCENE_MANAGED_CONTROL_PROFILES;
    window.__gosx_scene3d_register_control_profile = registerSceneManagedControlProfile;
    if (!window.__gosx_scene3d_api) {
      window.__gosx_scene3d_api = {};
    }
    Object.assign(window.__gosx_scene3d_api, {
      registerSceneManagedControlProfile,
      sceneManagedControlProfiles: SCENE_MANAGED_CONTROL_PROFILES,
    });
    if (window.document && window.document.documentElement) {
      window.document.documentElement.setAttribute(
        "data-gosx-scene3d-control-profiles",
        Object.keys(SCENE_MANAGED_CONTROL_PROFILES).sort().join(","),
      );
    }
  }

  registerSceneManagedControlProfile("fluid-object", {
    selector: '[data-gosx-scene3d-control-form="fluid-object"]',
    bind: sceneManagedLazyBind.bind(null, "sceneManagedFluidObjectBindForm"),
  });
  publishSceneManagedControlProfiles();


  registerSceneManagedControlProfile("water-tap", {
    selector: '[data-gosx-scene3d-control-form="water-tap"]',
    bind: sceneManagedLazyBind.bind(null, "sceneManagedPoolTapBind"),
  });
  publishSceneManagedControlProfiles();

  function bindSceneManagedControlForms(mount, sceneState, applyCommands, options) {
    if (typeof document === "undefined") return function() {};
    const bindings = [];
    const disposePanels = sceneManagedControlBindPanelToggles(document);
    Object.keys(SCENE_MANAGED_CONTROL_PROFILES).forEach(function(profileName) {
      const profile = SCENE_MANAGED_CONTROL_PROFILES[profileName];
      const forms = Array.prototype.slice.call(document.querySelectorAll(profile.selector));
      forms.forEach(function(form) {
        const binding = profile.bind(form, mount, sceneState, applyCommands, options || {});
        if (binding) bindings.push(binding);
      });
    });
    return function() {
      bindings.forEach(function(binding) {
        if (binding && typeof binding.dispose === "function") binding.dispose();
      });
      disposePanels();
    };
  }

  publishSceneManagedControlProfiles();
