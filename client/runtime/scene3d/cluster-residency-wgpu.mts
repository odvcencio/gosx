// Keeps the pages of a GSD3 asset that the picture needs on the GPU.
//
// The walk in cluster-hierarchy-wgpu.mts notes each page that it wants, and how
// much too coarse the surface is without it. This file reads the notes back,
// loads the pages that are missing, and lets go of the ones that nothing has
// asked for longest when the memory is full.
//
// A page is open while the walk may use it: once it is on the GPU, and so are
// the pages with the coarser clusters that it replaces. The pages with the
// coarsest are always there, so the whole mesh can be drawn whatever else is missing.
import { ResidentPages } from "./residency.ts";
import { NOTE_AGAIN, NOTE_LOST, NOTE_REDRAW } from "./cluster-hierarchy-wgpu.mts";
import { PAGED_VERTEX_BYTES, pageIndices } from "./cluster-pages-wgpu.mts";
import type { HierarchyData } from "./cluster-pages-wgpu.mts";

interface PageBuffer { size: number; destroy?: () => void; mapAsync?: (mode: number) => Promise<void>; getMappedRange?: () => ArrayBuffer; unmap?: () => void }

interface PageEncoder {
  copyBufferToBuffer(from: PageBuffer, at: number, to: PageBuffer, offset: number, size: number): void;
  clearBuffer(buffer: PageBuffer, offset: number, size: number): void;
  finish(): unknown;
}

interface PageDevice {
  queue: { writeBuffer(buffer: PageBuffer, offset: number, data: Uint8Array | Uint32Array | Float32Array): void; submit(commands: unknown[]): void };
  createBuffer(descriptor: { label: string; size: number; usage: number }): PageBuffer;
  createCommandEncoder(): PageEncoder;
}

export interface PageBuffers { vertices: PageBuffer; indices: PageBuffer; meshlets: PageBuffer; tree: PageBuffer }

const PAGE_CLOSED = 0x80000000;
// Bytes sent to the GPU in one frame, so that a fast connection does not make
// the picture stutter.
const PAGE_FRAME_BYTES = 8 * 1024 * 1024;
const PAGE_LOADS = 16, PAGE_READS = 64;
// A page that does not load rests for half a second, then for twice as long each
// time, up to about four minutes. After this many tries a warning says so.
const PAGE_TRIES = 6, PAGE_REST = 250, PAGE_RESTS = 10;
// Frames before kept shadows are drawn again while pages are still coming in.
const PAGE_SHADOW_FRAMES = 30;
// GPUBufferUsage: storage and copies both ways, then a map for reading and copies to it.
const PAGE_NOTES_USAGE = 0x80 | 0x04 | 0x08, PAGE_READ_USAGE = 0x01 | 0x08;

export class ClusterPages {
  readonly data: HierarchyData;
  // One word for each page: 0, or 16 times how much too coarse the picture was
  // without it, at worst. The first page's word has the bits that start with NOTE_.
  // Then the same for the shadow maps, which stays there for as long as they do.
  readonly notes: PageBuffer;
  #device: PageDevice;
  #to: PageBuffers;
  #pages: ResidentPages<number>;
  #staging: PageBuffer | null = null;
  #reading = false;
  // Whether a frame has left notes since the last look at them.
  #due = false;
  #asked = false;
  #lost = false;
  #dead = false;
  #free: number[] = [];
  // The place of each page on the GPU, or -1.
  #slot: Int32Array;
  #open: Uint8Array;
  #wanted: number[] = [];
  #tries = new Map<number, number>();
  #resting = new Set<number>();
  #version = 0;
  // Frames since the first page that kept shadows don't show yet.
  #news = 0;
  // What a page takes on the GPU.
  #pageBytes: number;

  // The scene's clusters and tree must have been uploaded as the file has them.
  constructor(device: PageDevice, data: HierarchyData, to: PageBuffers) {
    this.#device = device;
    this.data = data;
    this.#to = to;
    this.notes = device.createBuffer({ label: "gosx-hierarchy-notes", size: data.feedback ? data.pages.length * 8 : 4, usage: PAGE_NOTES_USAGE });
    this.#slot = new Int32Array(data.pages.length).fill(-1);
    this.#open = new Uint8Array(data.pages.length);
    const bytes = this.#pageBytes = data.roomVertices * PAGED_VERTEX_BYTES + data.roomIndices * 4;
    const loads = data.ranged ? PAGE_LOADS : PAGE_READS;
    this.#pages = new ResidentPages<number>({
      // The first slots are for the pages that are always there.
      maxResidentBytes: Math.max(1, data.slots - data.base) * bytes, maxUploadBytesPerFrame: Math.max(PAGE_FRAME_BYTES, bytes),
      maxConcurrentLoads: loads, maxRequestsPerFrame: loads,
      load: async (page, signal) => (data.loaded[page] || await data.fetchPage!(page, signal)).buffer as ArrayBuffer,
      upload: (page, geometry) => this.#put(page, geometry),
      dispose: (page) => this.#drop(page),
      onChange: () => { if (!this.#dead) data.changed?.(); },
      onError: (page, err) => this.#retry(page, err),
    });
    for (let slot = data.slots - 1; slot >= data.base; slot--) this.#free.push(slot);
    for (let page = 0; page < data.base; page++) {
      this.#send(page, page, data.loaded[page]!.buffer as ArrayBuffer);
      this.#setOpen(page);
    }
  }

  // frame goes before the walk of each frame. watch says to read the notes back
  // even if all pages are there.
  frame(watch = false): void {
    const { feedback, loaded, slots, base } = this.data;
    // Until something has asked for pages, take them in the order of the file.
    if (!this.#asked) this.#wanted = Array.from({ length: Math.min(loaded.length, slots) - base }, (_, i) => i + base);
    this.#load();
    // The frame's commands have gone to the GPU when this task ends.
    if (feedback || watch) void Promise.resolve().then(() => this.#read()).catch((err) => { if (!this.#dead) console.warn("Scene3D page feedback failed", err); });
  }

  // shadowVersion changes when shadows that are kept from frame to frame should be
  // drawn again: when the loading is over, and every now and then before that.
  // It is asked once a frame.
  shadowVersion(): number {
    if (this.#news && (!this.#busy() || ++this.#news > PAGE_SHADOW_FRAMES)) {
      this.#news = 0;
      this.#version++;
    }
    return this.#version;
  }

  // forgetShadows goes before the walks for shadow maps when every shadow is drawn again.
  forgetShadows(encoder: Pick<PageEncoder, "clearBuffer">): void {
    const half = this.notes.size / 2;
    if (this.data.feedback) encoder.clearBuffer(this.notes, half, half);
  }

  stats(): { pages: number; resident: number; slots: number } {
    return { pages: this.data.pages.length, resident: this.#slot.reduce((sum, slot) => sum + Number(slot >= 0), 0), slots: this.data.slots };
  }

  destroy(): void {
    this.#dead = true;
    this.#pages.destroy();
    this.notes.destroy?.();
    this.#staging?.destroy?.();
  }

  #load(): void {
    const wanted = this.#resting.size ? this.#wanted.filter((page) => !this.#resting.has(page)) : this.#wanted, busy = this.#busy();
    this.#pages.frame(wanted, () => this.#pageBytes);
    // Kept shadows wait for the last page, and nothing may want that one any more.
    if (busy && this.#news && !this.#busy()) this.data.changed?.();
  }

  // busy says whether more pages are on their way.
  #busy(): boolean {
    const { active, pendingBytes } = this.#pages.stats(), { arriving, loaded, pages } = this.data;
    return active > 0 || pendingBytes > 0 || (arriving && loaded.length < pages.length);
  }

  async #read(): Promise<void> {
    this.#due = true;
    if (this.#reading) return;
    this.#reading = true;
    try {
      while (this.#due && !this.#dead) {
        this.#due = false;
        const size = this.notes.size;
        this.#staging ??= this.#device.createBuffer({ label: "gosx-hierarchy-notes-read", size, usage: PAGE_READ_USAGE });
        const encoder = this.#device.createCommandEncoder();
        encoder.copyBufferToBuffer(this.notes, 0, this.#staging, 0, size);
        encoder.clearBuffer(this.notes, 0, this.data.feedback ? size / 2 : size);
        this.#device.queue.submit([encoder.finish()]);
        await this.#staging.mapAsync!(1);
        if (this.#dead) return;
        const notes = new Uint32Array(this.#staging.getMappedRange!());
        this.#want(notes);
        const said = notes[0]!;
        if (said & NOTE_REDRAW) this.#version++;
        if (said & NOTE_AGAIN) this.data.changed?.();
        if (said & NOTE_LOST && !this.#lost) console.warn("Scene3D has more copies in view than its lists on the GPU hold, so parts of them are missing");
        this.#lost ||= (said & NOTE_LOST) !== 0;
        this.#staging.unmap!();
        // A still scene has no next frame, so loading starts here.
        this.#load();
      }
    } finally {
      this.#reading = false;
    }
  }

  // want lists the pages that were asked for, the worst missed first, each after
  // the pages that it needs. Between pages that are missed about as much, the
  // ones that are there stay, or two would take turns in the last place. What
  // only shadows need goes last: some of them may be out of sight by now.
  #want(notes: Uint32Array): void {
    const { pages, loaded, fetchPage, slots, base } = this.data;
    const asked: number[] = [], shadows = notes.subarray(pages.length);
    for (let i = base; i < shadows.length; i++) if ((notes[i] || shadows[i]) && (fetchPage || loaded[i])) asked.push(i);
    if (!asked.length && !this.#asked) return;
    const missed = (i: number) => notes[i] || shadows[i]!;
    const rank = (i: number) => (notes[i] ? 64 : 0) + 2 * Math.floor(Math.log2(missed(i))) + (this.#slot[i]! >= 0 ? 1 : 0);
    asked.sort((a, b) => rank(b) - rank(a) || missed(b) - missed(a) || a - b);
    const list = new Set<number>();
    const add = (i: number) => {
      if (i < base || list.has(i)) return;
      pages[i]!.needs.forEach(add);
      list.add(i);
    };
    for (const i of asked) {
      if (list.size >= slots - base) break;
      add(i);
    }
    this.#asked = true;
    this.#wanted = [...list].slice(0, slots - base);
  }

  #retry(page: number, err: unknown): void {
    const tries = (this.#tries.get(page) || 0) + 1;
    this.#tries.set(page, tries);
    if (tries === PAGE_TRIES) console.warn("Scene3D meshlet page " + page + " did not load", err);
    this.#resting.add(page);
    if (this.#news) this.data.changed?.();
    setTimeout(() => {
      this.#resting.delete(page);
      if (this.#dead) return;
      this.#pages.retry(page);
      this.#load();
    }, PAGE_REST * 2 ** Math.min(tries, PAGE_RESTS));
  }

  #put(page: number, geometry: ArrayBuffer): number {
    const slot = this.#free.pop()!;
    this.#tries.delete(page);
    this.#send(page, slot, geometry);
    this.#setOpen(page);
    return page;
  }

  #drop(page: number): void {
    if (this.#dead) return;
    this.#setClosed(page);
    this.#free.push(this.#slot[page]!);
    this.#slot[page] = -1;
  }

  #send(i: number, slot: number, geometry: ArrayBuffer): void {
    const { data } = this, { queue } = this.#device;
    const page = data.pages[i]!, base = slot * data.roomVertices, start = slot * data.roomIndices;
    const local = pageIndices(new Uint8Array(geometry), page), indices = new Uint32Array(local.length);
    for (let k = 0; k < local.length; k++) indices[k] = base + local[k]!;
    const clusters = data.meshlets.slice(page.first * 48, (page.first + page.count) * 48), d = new DataView(clusters.buffer);
    for (let at = 24; at < clusters.length; at += 48) d.setUint32(at, start + d.getUint32(at, true), true);
    queue.writeBuffer(this.#to.vertices, base * PAGED_VERTEX_BYTES, new Uint8Array(geometry, 0, page.vertices * PAGED_VERTEX_BYTES));
    queue.writeBuffer(this.#to.indices, start * 4, indices);
    queue.writeBuffer(this.#to.meshlets, page.first * 48, clusters);
    this.#slot[i] = slot;
  }

  // setOpen opens a page if it can be, and the pages that were waiting for it.
  #setOpen(page: number): void {
    const { needs, usedBy } = this.data.pages[page]!;
    if (this.#open[page] || this.#slot[page]! < 0 || needs.some((i) => !this.#open[i])) return;
    this.#open[page] = 1;
    this.#news ||= 1;
    this.#mark(page, true);
    for (const i of usedBy) this.#setOpen(i);
  }

  #setClosed(page: number): void {
    if (!this.#open[page]) return;
    for (const i of this.data.pages[page]!.usedBy) this.#setClosed(i);
    this.#open[page] = 0;
    this.#mark(page, false);
  }

  // mark opens or closes the leaves of a page. The clusters that were simplified
  // from an open leaf have their real error, and no error otherwise.
  #mark(i: number, open: boolean): void {
    const { queue } = this.#device, { pages, clusters } = this.data, page = pages[i]!;
    const leaf = new Uint32Array([open ? i : PAGE_CLOSED + i]);
    for (const node of page.leaves) queue.writeBuffer(this.#to.tree, clusters * 16 + node * 32 + 28, leaf);
    page.raised.forEach((cluster, k) => queue.writeBuffer(this.#to.meshlets, cluster * 48 + 32, new Float32Array([open ? page.errors[k]! : 0])));
  }
}
