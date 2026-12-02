/** Development-only extension installed on window.__gosx_lantern.motion. */
interface LanternMotionStudio {
  listPrograms(): Array<{root: Element, id: string}>
  select(root: Element): Promise<void>
  /** Resolves after the final pose has been submitted and presented. */
  seek(ms: number): Promise<void>
  useSlot(slot: "v1" | "v2" | "v3"): Promise<void>
  /** Saves the active slot. Retrying unchanged pending edits reuses their batch key. */
  commit(): Promise<{
    ok: boolean
    results: Array<{ok: boolean, file: string, nodeId?: string, field: string, changed: boolean}>
    durationMs: number
  } | undefined>
  dispose(): Promise<void>
}

interface Window {
  __gosx_lantern?: {
    motion?: LanternMotionStudio
    open(): void
    close(): void
    toggle(): void
    render(): void
    setTab(tab: "scene3d" | "web"): void
    getTab(): "scene3d" | "web"
  }
}
