// WebGL2 temporal resolve. History stores color and depth in two capped targets.
// Silhouettes use the closest neighborhood depth and remove jitter from history UVs.
// Clear neighborhoods and changed surface depth reject history. The resolve
// shader and the mover velocity pass live in the TAA motion module.
function createSceneTemporalHistory(gl: any, post: any, motionPrograms?: any) {
    var targets: any[] | null = null, program: any = null, failed = false, index = 0, valid = false;
    var width = 0, height = 0, stamp = "";
    var previousProjection = new Float32Array(16);
    var previous = sceneTemporalCameraState(), pending = sceneTemporalCameraState();
    var lastResetReason = "", resets = 0, protectedCache: any[] = [];
    var jitter = new Float32Array(4), motion = createSceneWebGLMotionVectors(gl, motionPrograms), currentProjection: any = null;
    var motionOnly = false, motionValid = false, stillFrames = 0;
    function release() {
        if (targets) { disposeScenePostFBO(gl, targets[0]); disposeScenePostFBO(gl, targets[1]); }
        targets = null; valid = false; index = 0; motion.reset();
        currentProjection = null; motionOnly = motionValid = false;
        previous.at = NaN;
        protectedCache = [];
    }
    // Motion blur needs the last camera and object transforms. Do not
    // allocate color/depth histories or jitter a blur-only projection.
    function prepareMotion(size: { width: number; height: number }, projection: Float32Array, view: Float32Array) {
        if (!motionOnly || width !== size.width || height !== size.height) release();
        motionOnly = true; width = size.width; height = size.height;
        sceneTemporalFrameSnapshot(pending, previous, view, projection, 0, performance.now());
        if (sceneTemporalCameraResetReason(previous, pending)) motionValid = false;
        currentProjection = projection;
        motion.begin(false);
        return false;
    }
    function prepare(effects: any[], size: { width: number; height: number }, projection: Float32Array, view: Float32Array, canJitter: boolean, lights: any) {
        var upstream = effects.slice(0, effects.findIndex(e => e.kind === "taa") + 1), effect = upstream.at(-1);
        if (!effect && canJitter && effects.some(e => e.kind === "motionBlur")) return prepareMotion(size, projection, view);
        if (motionOnly) release();
        // Live custom inputs cannot seed reusable history; spatial AA avoids jitter.
        if (!effect || !canJitter || failed || upstream.some(e => e.kind === SCENE_POST_CUSTOM_POST)) { release(); return false; }
        if (!program) program = post.getProgram("taa", sceneWebGLTAAResolveSource());
        if (!program) { failed = true; return false; }
        var resized = !targets || width !== size.width || height !== size.height;
        var nextStamp = JSON.stringify([upstream, upstream.some(e => e.kind === "contactShadows") ? lights : null]);
        sceneTemporalFrameSnapshot(pending, previous, view, projection, 0, performance.now());
        var reason = sceneTemporalCameraResetReason(previous, pending) || (resized ? "resize" : stamp !== nextStamp ? "chain-change" : "");
        if (reason) {
            if (valid) resets++;
            lastResetReason = reason;
            valid = false;
        }
        stamp = nextStamp;
        if (resized) {
            release(); width = size.width; height = size.height;
            targets = post.targets(width, height);
            if (!targets) { failed = true; return false; }
            protectedCache = targets.map(t => t.colorTex);
        }
        // An invalid frame uses unjittered FXAA while resolve seeds fresh history.
        jitter[0] = jitter[1] = 0;
        if (valid) { post.jitter(projection, jitter, index, width, height); sceneTemporalRememberJitter(pending, projection, 0); }
        currentProjection = projection; motion.begin(effect.trackInstances === true);
        return valid;
    }
    function drawMotion(bundle: any, helpers: any, sceneTarget?: any) {
        stillFrames = bundle?.stillFrames || 0; if (!currentProjection) return null;
        var ready = motionOnly ? motionValid : valid;
        var velocity = motion.update(bundle, helpers, sceneTarget && sceneTarget.depthTex || null,
            [currentProjection, pending.view, previousProjection, previous.view], [width, height], ready);
        if (motionOnly) {
            previousProjection.set(currentProjection);
            var old = previous; previous = pending; pending = old;
            motionValid = true;
        }
        return velocity;
    }
    function resolve(input: any, source: any, effect: any, frame: any) {
        if (!targets || !program || !frame) return input;
        var output = targets[index % 2], history = targets[(index + 1) % 2];
        post.beginPostPass(program, input, output, width, height, source.depthTex);
        post.bindPostTexture(program, 2, "u_history", history.colorTex);
        post.bindPostTexture(program, 3, "u_historyDepth", history.depthTex);
        const location = (name: string) => sceneWaterUniformLocation(gl, program.program, name);
        var matrices = [currentProjection, sceneInvertOrthonormalView(pending.view), previous.view, previousProjection];
        var uniforms = ["u_projection", "u_inverseView", "u_previousView", "u_previousProjection"];
        for (var m = 0; m < 4; m++) gl.uniformMatrix4fv(location(uniforms[m]), false, matrices[m]);
        gl.uniform4f(location("u_temporalParams"), Math.max(0, Math.min(0.95, sceneNumber(effect.historyWeight, 0.9))), Math.max(0.5, Math.min(3, sceneNumber(effect.clampGamma, 1))), Math.max(0.0001, Math.min(0.1, sceneNumber(effect.depthThreshold, 0.01))), valid ? 1 + stillFrames : 0);
        gl.uniform4fv(location("u_temporalJitter"), jitter);
        motion.bindResolve(program.program);
        drawSceneFullscreenQuad(gl, post.vao);
        // Save exactly this frame's depth alongside its resolved color.
        post.copyDepth(source, output, width, height);
        // Motion uses the rendered projection, invalidation the pre-jitter snapshot.
        previousProjection.set(currentProjection);
        var old = previous; previous = pending; pending = old; previous.still = stillFrames > 0;
        jitter.copyWithin(2, 0); valid = true; index++;
        return output.colorTex;
    }
    return { prepare, motion: drawMotion, resolve, reset: release, ready: () => !!targets,
        resetReason: () => lastResetReason, resetCount: () => resets, protectedTextures: () => protectedCache,
        dispose() { release(); motion.dispose(); }, valid: () => valid };
}
